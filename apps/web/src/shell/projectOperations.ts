import {
  CUSTOM_AGENT_ID,
  GENERAL_AGENT_ID,
  PROJECT_CONTEXT_LIMITS,
  PROJECT_GOAL,
  PROJECT_MULTILINE,
  SESSION_PROMPT_CHARS,
  looksSecret,
  type CustomAgentCreate,
  type ProjectCoordinatorUpdate,
} from '@latch-code/protocol'
import { EARLIER_CHIEF_WORDS, findAgentTemplate, templateAvatar } from '../agents/templates.ts'
import { errorMessage, isUncertain } from '../core/api.ts'
import type { ShellState } from './useShellLayout.tsx'

export function stopProjectRun(shell: ShellState, id: string, runId: string | undefined) {
  // The project keeps the unknown outcome next to the stop control. A refusal must also be visible outside the session.
  void shell.cancelSession(id, runId).catch((cause: unknown) => {
    if (!isUncertain(cause)) shell.setToast({ tone: 'error', text: errorMessage(cause) })
  })
}

export type Action = 'update' | 'unbind' | 'retire' | 'add' | 'remove' | 'message' | 'chief'
export interface Operation {
  action: Action
  payload: ProjectCoordinatorUpdate & {
    prompt?: string
    milestone?: number
    text?: string
    outsideMemory?: true
    id?: string
    abandonStart?: true
  }
  creation?: CustomAgentCreate
}

export function chiefCreation(harnessId: string, requestId: string): CustomAgentCreate {
  const template = findAgentTemplate('chief')!
  return {
    requestId,
    name: template.name,
    description: template.description,
    avatar: templateAvatar(template),
    instructions: template.instructions,
    harnessId,
    mode: 'agent',
    skills: [],
    canDispatchCode: true,
    dispatchPreferences: { mode: 'always' },
  }
}

const id = (v: unknown): v is string => typeof v === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(v)
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const only = (v: object, keys: string[]) => Object.keys(v).every(key => keys.includes(key))
const content = (v: unknown, limit: number): v is string =>
  typeof v === 'string' && v.length <= limit && !!v.trim() && PROJECT_MULTILINE.test(v)
export const safeToKeep = (value: string) => value.length <= 128_000 && !looksSecret(value)

/** Only the exact Host receipt can clear the saved operation and its draft. A recovered
 * first turn can be confirmed without increasing the project's configuration revision. */
export function confirmsProjectWrite(op: Operation, value: unknown, sessionId?: string): value is { auditMissing?: true } {
  if (!record(value) || value.requestId !== op.payload.requestId || (value.auditMissing !== undefined && value.auditMissing !== true))
    return false
  if (op.action === 'message') {
    return (
      op.payload.milestone !== undefined
      && value.milestone === op.payload.milestone
      && typeof value.sessionId === 'string'
      && !!value.sessionId.trim()
      && (sessionId === undefined || value.sessionId === sessionId)
    )
  }
  return (
    op.action !== 'chief'
    && typeof value.revision === 'number'
    && Number.isSafeInteger(value.revision)
    && (value.revision > op.payload.baseRevision || (op.payload.abandonStart === true && value.revision === op.payload.baseRevision))
  )
}

/** The Agent create endpoint returns a definition. Never publish a different role on the strength of a success status. */
export function confirmedChief(value: unknown, template: CustomAgentCreate): value is { id: string; revision: number } {
  if (
    !record(value)
    || typeof value.id !== 'string'
    || !CUSTOM_AGENT_ID.test(value.id)
    || typeof value.revision !== 'number'
    || !Number.isSafeInteger(value.revision)
    || value.revision < 1
  )
    return false
  // An edited role still proves creation. The caller must stop before publishing it.
  return (
    value.revision > 1
    || (value.name === template.name
      && value.harnessId === template.harnessId
      && value.mode === template.mode
      && value.instructions === template.instructions
      && value.canDispatchCode === true
      && Array.isArray(value.skills)
      && value.skills.length === 0
      && (value.ownSkills === undefined || (Array.isArray(value.ownSkills) && value.ownSkills.length === 0)))
  )
}

/** Storage is untrusted. A retry can only repeat one of the exact requests the UI can make, never arbitrary Agent settings. */
export function restoreOperation(raw: string | null, all: boolean): Operation | undefined {
  if (!raw || !safeToKeep(raw)) return undefined
  let op: unknown
  try {
    op = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!record(op) || !record(op.payload) || !only(op, op.action === 'chief' ? ['action', 'payload', 'creation'] : ['action', 'payload']))
    return undefined
  const { action, payload: input, creation } = op
  const {
    requestId,
    baseRevision,
    prompt,
    milestone,
    text,
    outsideMemory,
    goal,
    agentId,
    sharePersonalMemory,
    dispatchMode,
    roleRevision,
  } = input
  if (!id(requestId) || typeof baseRevision !== 'number' || !Number.isSafeInteger(baseRevision) || baseRevision < 0) return undefined
  const exact = (...keys: string[]) => only(input, ['requestId', 'baseRevision', ...keys])
  const payload = { requestId, baseRevision }
  switch (action) {
    case 'retire':
      if (exact()) return { action, payload }
      if (all && exact('abandonStart') && input.abandonStart === true) return { action, payload: { ...payload, abandonStart: true } }
      break
    case 'unbind':
      if (all && exact()) return { action, payload }
      break
    case 'message':
      if (
        exact('prompt', 'milestone')
        && content(prompt, SESSION_PROMPT_CHARS)
        && typeof milestone === 'number'
        && Number.isSafeInteger(milestone)
        && milestone > 0
      )
        return { action, payload: { ...payload, prompt, milestone } }
      break
    case 'add':
      if (
        exact('text', 'outsideMemory')
        && content(text, PROJECT_CONTEXT_LIMITS.memoryChars)
        && (outsideMemory === undefined || outsideMemory === true)
      )
        return { action, payload: { ...payload, text, ...(outsideMemory ? { outsideMemory } : {}) } }
      break
    case 'remove':
      if (exact('id') && id(input.id)) return { action, payload: { ...payload, id: input.id } }
      break
    case 'update':
      if (exact('goal') && typeof goal === 'string' && goal.length <= PROJECT_CONTEXT_LIMITS.goal && PROJECT_GOAL.test(goal))
        return { action, payload: { ...payload, goal } }
      if (
        all
        && exact('agentId', 'sharePersonalMemory', 'dispatchMode', 'roleRevision')
        && (roleRevision === undefined
          || roleRevision === null
          || (sharePersonalMemory !== true && typeof roleRevision === 'number' && Number.isSafeInteger(roleRevision) && roleRevision > 0))
        && typeof agentId === 'string'
        && (agentId === GENERAL_AGENT_ID || CUSTOM_AGENT_ID.test(agentId))
        && (typeof sharePersonalMemory === 'boolean' || sharePersonalMemory === undefined)
        && (dispatchMode === 'always' || dispatchMode === 'smart' || dispatchMode === 'defaults')
      )
        return {
          action,
          payload: {
            ...payload,
            agentId,
            dispatchMode,
            ...(roleRevision !== undefined ? { roleRevision } : {}),
            ...(sharePersonalMemory !== undefined ? { sharePersonalMemory } : {}),
          },
        }
      break
    case 'chief':
      if (
        all
        && exact()
        && record(creation)
        && id(creation.requestId)
        && typeof creation.harnessId === 'string'
        && /^[a-zA-Z0-9_-]{1,128}$/u.test(creation.harnessId)
      ) {
        // The Host matches a repeat with its receipt by the whole request, so one saved before an upgrade keeps its words.
        const now = chiefCreation(creation.harnessId, creation.requestId)
        const saved = JSON.stringify(creation)
        const sent = [now, ...EARLIER_CHIEF_WORDS.map(words => ({ ...now, ...words }))].find(known => JSON.stringify(known) === saved)
        if (sent) return { action, payload, creation: sent }
      }
      break
  }
  return undefined
}
